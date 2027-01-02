import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ExtensionFactory } from "../src/core/extensions/index.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createTestExtensionsResult } from "./utilities.ts";

describe("Input Event", () => {
	async function createRunner(...factories: ExtensionFactory[]) {
		const result = await createTestExtensionsResult(
			factories.map((factory, index) => ({ id: `e${index}`, factory })),
		);
		const sm = SessionManager.inMemory();
		const mr = ModelRegistry.inMemory(AuthStorage.inMemory());
		return new ExtensionRunner(result.extensions, result.runtime, process.cwd(), sm, mr);
	}

	it("returns continue when no handlers, undefined return, or explicit continue", async () => {
		// No handlers
		expect((await (await createRunner()).emitInput("x", undefined, "interactive")).action).toBe("continue");
		// Returns undefined
		let r = await createRunner((volt) => {
			volt.on("input", async () => {});
		});
		expect((await r.emitInput("x", undefined, "interactive")).action).toBe("continue");
		// Returns explicit continue
		r = await createRunner((volt) => {
			volt.on("input", async () => ({ action: "continue" }));
		});
		expect((await r.emitInput("x", undefined, "interactive")).action).toBe("continue");
	});

	it("transforms text and preserves images when omitted", async () => {
		const r = await createRunner((volt) => {
			volt.on("input", async (e) => ({ action: "transform", text: `T:${e.text}` }));
		});
		const imgs = [{ type: "image" as const, data: "orig", mimeType: "image/png" }];
		const result = await r.emitInput("hi", imgs, "interactive");
		expect(result).toEqual({ action: "transform", text: "T:hi", images: imgs });
	});

	it("transforms and replaces images when provided", async () => {
		const r = await createRunner((volt) => {
			volt.on("input", async () => ({
				action: "transform",
				text: "X",
				images: [{ type: "image", data: "new", mimeType: "image/jpeg" }],
			}));
		});
		const result = await r.emitInput("hi", [{ type: "image", data: "orig", mimeType: "image/png" }], "interactive");
		expect(result).toEqual({
			action: "transform",
			text: "X",
			images: [{ type: "image", data: "new", mimeType: "image/jpeg" }],
		});
	});

	it("chains transforms across multiple handlers", async () => {
		const r = await createRunner(
			(volt) => {
				volt.on("input", async (e) => ({ action: "transform", text: `${e.text}[1]` }));
			},
			(volt) => {
				volt.on("input", async (e) => ({ action: "transform", text: `${e.text}[2]` }));
			},
		);
		const result = await r.emitInput("X", undefined, "interactive");
		expect(result).toEqual({ action: "transform", text: "X[1][2]", images: undefined });
	});

	it("short-circuits on handled and skips subsequent handlers", async () => {
		let secondHandlerCalled = false;
		const r = await createRunner(
			(volt) => {
				volt.on("input", async () => ({ action: "handled" }));
			},
			(volt) => {
				volt.on("input", async () => {
					secondHandlerCalled = true;
				});
			},
		);
		expect(await r.emitInput("X", undefined, "interactive")).toEqual({ action: "handled" });
		expect(secondHandlerCalled).toBe(false);
	});

	it("passes source correctly for all source types", async () => {
		let seenSource: string | undefined;
		const r = await createRunner((volt) => {
			volt.on("input", async (e) => {
				seenSource = e.source;
				return { action: "continue" };
			});
		});
		for (const source of ["interactive", "rpc", "extension"] as const) {
			await r.emitInput("x", undefined, source);
			expect(seenSource).toBe(source);
		}
	});

	it("passes streamingBehavior correctly", async () => {
		let seenStreamingBehavior: string | undefined;
		const r = await createRunner((volt) => {
			volt.on("input", async (e) => {
				seenStreamingBehavior = e.streamingBehavior;
				return { action: "continue" };
			});
		});
		await r.emitInput("x", undefined, "interactive", "steer");
		expect(seenStreamingBehavior).toBe("steer");
		await r.emitInput("x", undefined, "interactive", "followUp");
		expect(seenStreamingBehavior).toBe("followUp");
		await r.emitInput("x", undefined, "interactive");
		expect(seenStreamingBehavior).toBeUndefined();
	});

	it("catches handler errors and continues", async () => {
		const r = await createRunner((volt) => {
			volt.on("input", async () => {
				throw new Error("boom");
			});
		});
		const errs: string[] = [];
		r.onError((e) => errs.push(e.error));
		const result = await r.emitInput("x", undefined, "interactive");
		expect(result.action).toBe("continue");
		expect(errs).toContain("boom");
	});

	it("hasHandlers returns correct value", async () => {
		let r = await createRunner();
		expect(r.hasHandlers("input")).toBe(false);
		r = await createRunner((volt) => {
			volt.on("input", async () => {});
		});
		expect(r.hasHandlers("input")).toBe(true);
	});
});
