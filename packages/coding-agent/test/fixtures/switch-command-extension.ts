/**
 * A single-file extension with a `switch-to` command that moves its client to
 * the stored session its arguments name, a session reference as JSON, through
 * `ctx.switchSession`.
 */

import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import type { SessionReference } from "../../src/core/session-manager.ts";

export const manifest = {
	id: "switch-command",
	displayName: "Switch command",
} as const;

export default function switchCommandExtension(volt: ExtensionAPI): void {
	volt.registerCommand("switch-to", {
		description: "Switch to a stored session",
		handler: async (args, ctx) => {
			await ctx.switchSession(JSON.parse(args) as SessionReference);
		},
	});
}
