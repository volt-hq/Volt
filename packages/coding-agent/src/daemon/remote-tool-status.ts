/** How the daemon log, `volt daemon status`, and `/remote` word what the settings take from conversations phones open. */

import { allToolNames } from "../core/tools/tool-names.ts";

/** The denied names as configured, each that is no built-in tool marked: an extension's tool, or a misspelling. */
export function formatDeniedPhoneTools(denyTools: readonly string[]): string {
	const builtInToolNames: ReadonlySet<string> = allToolNames;
	return denyTools.map((name) => (builtInToolNames.has(name) ? name : `${name} (not a built-in tool)`)).join(", ");
}

/** What the leftover `remote.allowTools` at `path` in the global settings does, and how to replace it. */
export function describeLeftoverRemoteAllowTools(path: string): string {
	return `\`${path}\` is no longer supported and blocks every tool in conversations phones open: remove it from settings.json, list the tools phones must not have in \`remote.denyTools\`, then run \`volt daemon restart\`.`;
}
