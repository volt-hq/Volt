/**
 * A single-file extension that leaves work running: `/delegate <count>` starts
 * that many `general` subagents, with the tasks `delegatedTasks` names, and
 * `/hold` starts work of the extension's own kind that runs until it is
 * stopped. Starting subagents needs the `exec` permission, which a test
 * acknowledges before a conversation loads the extension.
 */

import type { ExtensionAPI } from "../../src/core/extensions/types.ts";

export const manifest = {
	id: "delegating",
	displayName: "Delegating",
	permissions: ["exec"],
} as const;

/** The tasks `/delegate <count>` starts its subagents with, in order. */
export function delegatedTasks(count: number): string[] {
	return Array.from({ length: count }, (_, index) => `delegated task ${index + 1}`);
}

export default function delegatingExtension(volt: ExtensionAPI): void {
	volt.registerCommand("delegate", {
		handler: async (args, ctx) => {
			for (const task of delegatedTasks(Number(args))) await ctx.subagents.start({ agent: "general", task });
		},
	});
	volt.registerWorkKind("hold");
	volt.registerCommand("hold", {
		handler: async (_args, ctx) => {
			await ctx.startWork("hold", { title: "Held work" }, async ({ signal }) => {
				await new Promise<void>((resolve) => {
					signal.addEventListener("abort", () => resolve(), { once: true });
					if (signal.aborted) resolve();
				});
				return { outcome: "cancelled" };
			});
		},
	});
}
