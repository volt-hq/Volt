/** How the daemon log, `volt daemon status`, and `/remote` word what takes tools from conversations phones open. */

import { getCliCommand } from "../config.ts";
import { allToolNames } from "../core/tools/tool-names.ts";

/** The denied names as configured, each that is no built-in tool marked: an extension's tool, or a misspelling. */
export function formatDeniedPhoneTools(denyTools: readonly string[]): string {
	const builtInToolNames: ReadonlySet<string> = allToolNames;
	return denyTools.map((name) => (builtInToolNames.has(name) ? name : `${name} (not a built-in tool)`)).join(", ");
}

/** What the leftover `remote.allowTools` at `path` in the global settings does, and how to replace it. */
export function describeLeftoverRemoteAllowTools(path: string): string {
	return `\`${path}\` is no longer supported and blocks every tool in conversations phones open: remove it from settings.json, list the tools phones must not have in \`remote.denyTools\`, then run \`${getCliCommand()} daemon restart\`.`;
}

/**
 * What the tool list that the stored workspace `name` still had does, and how to replace it. The restart comes before
 * the workspace is added again: the daemon reads `remote.denyTools` only when it starts.
 */
export function describeBlockedWorkspace(name: string): string {
	return `Workspace \`${name}\` still had a tool list of its own, which is no longer supported, so conversations phones open in it get no tools. List any tools phones must not have in \`remote.denyTools\` and run \`${getCliCommand()} daemon restart\`; then run \`${getCliCommand()} remote workspace remove\` and \`${getCliCommand()} remote workspace add\` for it.`;
}
