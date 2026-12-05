/**
 * The CLI's app startup, loaded by `cli.ts` for every command other than `--version`.
 */
import { handleLspAuditCommand } from "./cli/lsp-audit.ts";
import { configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { main } from "./main.ts";

export async function runCli(args: string[]): Promise<void> {
	if (await handleLspAuditCommand(args)) return;
	// Configure undici only for normal startup, never for an offline audit.
	configureHttpDispatcher();
	await main(args);
}
