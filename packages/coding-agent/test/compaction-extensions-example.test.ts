/**
 * Verify the documentation example from extensions.md compiles and executes end-to-end.
 */

import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, SessionBeforeCompactEvent, SessionCompactEvent } from "../src/core/extensions/index.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

describe("Documentation example", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) {
			await harnesses.pop()?.cleanup();
		}
	});

	it("custom compaction example executes and persists custom summary", async () => {
		let beforeCompactCalls = 0;
		let compactCalls = 0;
		let capturedCompactEvent: SessionCompactEvent | undefined;

		// This is the example from extensions.md - verify it compiles and works at runtime
		const exampleExtension = (volt: ExtensionAPI) => {
			volt.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx) => {
				beforeCompactCalls += 1;
				const { preparation, branchEntries } = event;
				const { sessionManager, modelRegistry } = ctx;
				const { messagesToSummarize, turnPrefixMessages, tokensBefore, firstKeptEntryId, isSplitTurn } =
					preparation;

				expect(Array.isArray(messagesToSummarize)).toBe(true);
				expect(Array.isArray(turnPrefixMessages)).toBe(true);
				expect(typeof isSplitTurn).toBe("boolean");
				expect(typeof tokensBefore).toBe("number");
				expect(typeof sessionManager.getEntries).toBe("function");
				expect(typeof modelRegistry.getApiKeyAndHeaders).toBe("function");
				expect(typeof firstKeptEntryId).toBe("string");
				expect(Array.isArray(branchEntries)).toBe(true);

				const summary = messagesToSummarize
					.filter((m) => m.role === "user")
					.map((m) => `- ${typeof m.content === "string" ? m.content.slice(0, 100) : "[complex]"}`)
					.join("\n");

				return {
					compaction: {
						summary: `User requests:\n${summary}`,
						firstKeptEntryId,
						tokensBefore,
					},
				};
			});

			volt.on("session_compact", async (event: SessionCompactEvent) => {
				compactCalls += 1;
				capturedCompactEvent = event;
				const entry = event.compactionEntry;
				const fromExtension = event.fromExtension;

				expect(entry.type).toBe("compaction");
				expect(typeof entry.summary).toBe("string");
				expect(typeof entry.tokensBefore).toBe("number");
				expect(typeof fromExtension).toBe("boolean");
			});
		};

		const harness = await createHarness({
			extensionFactories: [{ factory: exampleExtension, permissions: ["secrets"] }],
			settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("First answer"), fauxAssistantMessage("Second answer")]);

		await harness.session.prompt("First request");
		await harness.session.prompt("Second request");
		const result = await harness.session.compact();

		expect(beforeCompactCalls).toBe(1);
		expect(compactCalls).toBe(1);
		expect(result.summary).toContain("User requests:\n- ");
		expect(result.summary).toContain("First request");
		expect(capturedCompactEvent?.fromExtension).toBe(true);
		expect(capturedCompactEvent?.compactionEntry.summary).toBe(result.summary);
	});
});
